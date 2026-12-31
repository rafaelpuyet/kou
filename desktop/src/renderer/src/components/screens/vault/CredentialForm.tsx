import { cardExpired, parseCardExpiry, validCardNumber } from "@kou/protocol";
import { type FormEvent, type InputHTMLAttributes, useState } from "react";
import type { VaultCredentialInput, VaultCredentialSummary } from "../../../api/models";
import { useI18n } from "../../../i18n";
import { formatCardNumber, formatExpiry, validDomain } from "./helpers";

/** What a login or a card holds. Editing one, a secret left empty stays as it is saved. */
export function CredentialForm({
  type,
  saved,
  busy,
  onSave,
  onCancel,
}: {
  type: "login" | "card";
  saved?: VaultCredentialSummary;
  busy: boolean;
  onSave: (input: VaultCredentialInput) => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const [title, setTitle] = useState(saved?.title ?? "");
  const [identifier, setIdentifier] = useState(saved?.identifier ?? "");
  const [password, setPassword] = useState("");
  const [domain, setDomain] = useState(saved?.domain ?? "");
  const [number, setNumber] = useState("");
  const [expiry, setExpiry] = useState(saved?.expiry ?? "");
  const [cvv, setCvv] = useState("");
  const [error, setError] = useState<string | null>(null);
  const id = saved?.id ?? "new";

  function submit(submitted: FormEvent) {
    submitted.preventDefault();
    const text = { title: title.trim(), identifier: identifier.trim(), domain: domain.trim(), number: number.trim(), expiry: expiry.trim(), cvv: cvv.trim() };
    const needed = type === "login" ? [text.title, text.identifier, text.domain] : [text.title, text.expiry];
    const secrets = type === "login" ? [password] : [text.number, text.cvv];
    const expires = parseCardExpiry(text.expiry);
    let problem: string | null = null;
    if ([...needed, ...(saved ? [] : secrets)].includes("")) problem = t("vault.required");
    else if (type === "login" && !validDomain(text.domain)) problem = t("vault.domainInvalid");
    else if (type === "card" && text.number && !validCardNumber(text.number)) problem = t("vault.cardNumberInvalid");
    else if (type === "card" && !expires) problem = t("vault.expiryInvalid");
    else if (type === "card" && expires && text.expiry !== saved?.expiry && cardExpired(expires)) problem = t("vault.cardExpired");
    else if (type === "card" && text.cvv && !/^\d{3,4}$/.test(text.cvv)) problem = t("vault.cvvInvalid");
    setError(problem);
    if (problem !== null) return;
    onSave(type === "login"
      ? { type, title: text.title, identifier: text.identifier, password, domain: text.domain }
      : { type, title: text.title, number: text.number, expiry: text.expiry, cvv: text.cvv });
  }

  const field = (name: string, label: string, value: string, change: (value: string) => void, more: InputHTMLAttributes<HTMLInputElement> = {}) => (
    <div className="field">
      <label className="field-label" htmlFor={`vault-${id}-${name}`}>{label}</label>
      <input id={`vault-${id}-${name}`} className="input" autoComplete="off" spellCheck={false} value={value} disabled={busy}
        onChange={(event) => change(event.target.value)} {...more} />
    </div>
  );
  // The digits before the cursor stay before it, whatever the format adds or takes.
  const formatted = (format: (value: string) => string, change: (value: string) => void): InputHTMLAttributes<HTMLInputElement> => ({
    inputMode: "numeric",
    onChange: ({ target }) => {
      const next = format(target.value);
      const tail = target.value.slice(target.selectionEnd ?? target.value.length).replace(/\D/g, "").length;
      change(next);
      requestAnimationFrame(() => {
        let at = next.length;
        for (let left = tail; left > 0 && at > 0; at -= 1) if (/\d/.test(next.charAt(at - 1))) left -= 1;
        target.setSelectionRange(at, at);
      });
    },
  });
  const unchanged = saved ? t("vault.unchanged") : undefined;

  return (
    <form className={saved ? "vault-form vault-inside" : "vault-form vault-panel"} onSubmit={submit}>
      {field("title", t("settings.vaultTitle"), title, setTitle)}
      {type === "login" ? (
        <>
          {field("identifier", t("settings.vaultIdentifier"), identifier, setIdentifier)}
          {field("password", t("settings.vaultPassword"), password, setPassword, { type: "password", autoComplete: "new-password", placeholder: unchanged })}
          {field("domain", t("settings.vaultDomain"), domain, setDomain, { placeholder: t("vault.domainPlaceholder") })}
        </>
      ) : (
        <>
          {field("number", t("settings.vaultNumber"), number, setNumber, { ...formatted(formatCardNumber, setNumber), placeholder: saved ? `•••• ${saved.last4}` : undefined })}
          <div className="vault-pin-row">
            {field("expiry", t("settings.vaultExpiry"), expiry, setExpiry, { ...formatted(formatExpiry, setExpiry), placeholder: t("vault.expiryPlaceholder") })}
            {field("cvv", t("settings.vaultCvv"), cvv, (value) => setCvv(value.replace(/\D/g, "")), { type: "password", inputMode: "numeric", maxLength: 4, placeholder: unchanged })}
          </div>
        </>
      )}
      {error && <p className="error-text" role="alert">{error}</p>}
      <div className="settings-save">
        <button type="button" className="btn btn-soft" disabled={busy} onClick={onCancel}>{t("common.cancel")}</button>
        <button type="submit" className="btn btn-primary" disabled={busy}>{t("common.save")}</button>
      </div>
    </form>
  );
}
